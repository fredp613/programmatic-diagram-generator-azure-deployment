# Orderflow — System Design

Orderflow accepts orders over an HTTPS API behind an Application Load Balancer.
The API runs as ECS Fargate tasks; each writes the order to DynamoDB and places
a message on an SQS queue. A fulfilment worker, also on Fargate, consumes the
queue, calls Stripe to capture payment, and writes the receipt to S3. A failed
capture is retried three times and then moves to a dead-letter queue that pages
the on-call engineer. CloudWatch collects metrics from every task and alarms on
queue depth. Static assets are served from S3 through CloudFront. Secrets live
in Secrets Manager and are read by the tasks at start-up.
